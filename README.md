[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/Q5Q6UAODC)

# ChristheDM-s-Outfit-Manager
This module is used to create Outfits for sprite-based tokens. Press the "G" key or look in the token controls for a button to open the Outfit Manager. 

Each Outfit can be given a name, an image and a Height. Think of Height as "Layer Priority", as if you were using Photoshop. 

You can setup "Tabs" to easily organize which outfits go where. 

Buttons:
Delete: You can delete an Outfit by clicking the Trash Can Icons

Swap Tab: Each outfit has a button that lets you swap what tabs the outfit is in. 
Create Item: Clicking this will automatically create an "Equipment" type item with the name of the Outfit that you defined.

How it Works: 
When you have an Outfit's name and image path setup, you can give an actor any item with the name matching the outfit. When the item is equipped, it will LAYER the outfit's art ONTOP of the actor's token on the map ( or below if you set the height to anything lower than 0)

Example: 
- My actor's token is a generic sprite
- I equip a "Ponytail Hair" that will now layer ontop of the token so the token has hair.
- I equip a "Tuxedo" item that will now layer ontop of the token so they have clothes.

Dependencies 
This is meant to work with the module "Pokemon Assets" as you can use it to layer Spritesheets onto your Actor's token so your token can walk around and have new clothes/hair. 

Token Configuration 
In an actor's token configuration area, goto the Appearance and you will see "Layer Token Art" you can click a button to open up a manager that will let you manually add outfits to a specific token and manage the layers. 

Warning
By using this module, you accept that you are okay with AI being used to assist in the creation of the module. 


https://github.com/user-attachments/assets/7e462d45-d68a-44ac-8a64-f683a44ebacb

